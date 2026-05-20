const express = require("express");
const crypto = require("crypto");
require("dotenv").config();
const admin = require("firebase-admin");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const app = express();
const cors = require("cors");
const stripe = require("stripe")(process.env.STRIPE_SECRET);
const port = process.env.PORT || 3000;

const serviceAccount = require("./z-zap-shift-firebase-admin.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

// middleware

app.use(cors());
app.use(express.json());

const verifyToken = async (req, res, next) => {
  const token = req.headers.authorization;

  if (!token) {
    return res.status(401).send({ message: "unauthorized access" });
  }

  try {
    const tokenID = token.split(" ")[1];
    const decoded = await admin.auth().verifyIdToken(tokenID);
    req.decoded_email = decoded.email;
    next();
  } catch (error) {
    return res.status(401).send({ message: "unauthorize access" });
  }
};

// database connection

const generateTrackingId = () => {
  const prefix = "PRCL";
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const random = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-${date}-${random}`;
};

// console.log(process.env.STRIPE_SECRET);

const uri = `mongodb://${process.env.DB_USER}:${process.env.DB_PASS}@ac-lhxyv4k-shard-00-00.fylhnae.mongodb.net:27017,ac-lhxyv4k-shard-00-01.fylhnae.mongodb.net:27017,ac-lhxyv4k-shard-00-02.fylhnae.mongodb.net:27017/?ssl=true&replicaSet=atlas-a1gkjj-shard-0&authSource=admin&appName=Cluster0`;

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    const db = client.db("zap_shift_db");
    const parcelCollection = db.collection("parcels");
    const userCollection = db.collection("users");
    const paymentCollection = db.collection("payments");
    const ridersCollection = db.collection("riders");
    const trackingsCollection = db.collection("trackings");

    const verifyAdmin = async (req, res, next) => {
      try {
        const email = req.decoded_email;

        const query = { email };

        const user = await userCollection.findOne(query);

        if (!user || user.role !== "admin") {
          return res.status(403).send({
            message: "Forbidden Access: Admin only",
          });
        }

        next();
      } catch (error) {
        // console.log(error);
        res.status(500).send({
          message: "Internal Server Error",
        });
      }
    };

    const logTracking = async (trackingId, status) => {
      const log = {
        trackingId,
        status,
        details: status.split("-").join(" "),
        createAt: new Date(),
      };

      const result = await trackingsCollection.insertOne(log);
      return result;
    };

    // user related api

    app.post("/users", async (req, res) => {
      const user = req.body;
      user.role = "user";
      user.created_at = new Date();

      const email = user.email;
      const userExists = await userCollection.findOne({ email });

      if (userExists) {
        return res.send({ message: "already exists" });
      }

      const result = await userCollection.insertOne(user);
      res.send(result);
    });

    app.delete("/users/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await userCollection.deleteOne(query);
      res.send(result);
    });

    app.get("/users", verifyToken, verifyAdmin, async (req, res) => {
      const searchText = req.query.searchText;
      const query = {};

      if (searchText) {
        // query.displayName = {$regex: searchText, $options: "i"}
        query.$or = [
          { displayName: { $regex: searchText, $options: "i" } },
          { email: { $regex: searchText, $options: "i" } },
        ];
      }
      const result = await userCollection
        .find(query)
        .sort({ created_at: -1 })
        .limit(15)
        .toArray();
      res.send(result);
    });

    app.get("/users/:email/role", async (req, res) => {
      const email = req.params.email;
      const query = { email };
      const user = await userCollection.findOne(query);
      res.send({ role: user?.role || "user" });
    });

    app.patch("/users/:id/role", async (req, res) => {
      const roleInfo = req.body;
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const update = {
        $set: {
          role: roleInfo.role,
        },
      };

      const result = await userCollection.updateOne(query, update);
      res.send(result);
    });

    // parcels related APIs

    app.get("/parcels", verifyToken, async (req, res) => {
      const { email, deliveryStatus } = req.query;
      const query = {};
      if (email) {
        query.senderEmail = email;
      }

      if (deliveryStatus) {
        query.deliveryStatus = deliveryStatus;
      }
      const result = await parcelCollection
        .find(query)
        .sort({ created_at: -1 })
        .toArray();
      res.send(result);
    });

    app.get("/parcels/user-stats", async (req, res) => {
      const email = req.query.email;

      const pipeline = [
        {
          $match: { senderEmail: email },
        },
        {
          $group: {
            _id: null,
            totalParcels: { $sum: 1 },
            totalSpent: { $sum: "$cost" },
            totalPaid: {
              $sum: { $cond: [{ $eq: ["$payment_status", "paid"] }, 1, 0] },
            },
            totalUnpaid: {
              $sum: { $cond: [{ $eq: ["$payment_status", "unpaid"] }, 1, 0] },
            },
            pendingPickup: {
              $sum: {
                $cond: [{ $eq: ["$deliveryStatus", "pending-pickup"] }, 1, 0],
              },
            },
            riderAssigned: {
              $sum: {
                $cond: [{ $eq: ["$deliveryStatus", "rider_assigned"] }, 1, 0],
              },
            },
            delivered: {
              $sum: {
                $cond: [{ $eq: ["$deliveryStatus", "parcel_delivered"] }, 1, 0],
              },
            },
          },
        },
        {
          $project: { _id: 0 },
        },
      ];

      const result = await parcelCollection.aggregate(pipeline).toArray();
      res.send(result[0]);
    });

    app.get("/parcels/rider", verifyToken, async (req, res) => {
      const { riderEmail, deliveryStatus } = req.query;

      // console.log(riderEmail, deliveryStatus);
      const query = {};
      if (riderEmail) {
        query.riderEmail = riderEmail;
      }

      if (deliveryStatus !== "parcel_delivered") {
        query.deliveryStatus = { $nin: ["parcel_delivered"] };
      } else {
        query.deliveryStatus = deliveryStatus;
      }

      const cursor = parcelCollection.find(query);
      const result = await cursor.toArray();
      res.send(result);
    });

    // single parcel data

    app.patch("/parcels/:id/reject-rider", async (req, res) => {
      try {
        const id = req.params.id;

        const parcel = await parcelCollection.findOne({
          _id: new ObjectId(id),
        });

        if (!parcel) {
          return res.status(404).send({ message: "Parcel not found" });
        }

        // 1. parcel update (remove rider)
        const parcelUpdate = await parcelCollection.updateOne(
          { _id: new ObjectId(id) },
          {
            $set: {
              deliveryStatus: "pending-pickup",
              riderId: null,
              riderName: null,
              riderEmail: null,
            },
          },
        );

        // 2. rider workStatus update
        if (parcel.riderId) {
          await ridersCollection.updateOne(
            { _id: new ObjectId(parcel.riderId) },
            {
              $set: {
                workStatus: "available",
              },
            },
          );
        }

        res.send(parcelUpdate);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.patch("/parcels/:id/status", async (req, res) => {
      const { deliveryStatus, riderId, trackingId } = req.body;
      const query = { _id: new ObjectId(req.params.id) };
      const updateDoc = {
        $set: {
          deliveryStatus: deliveryStatus,
        },
      };

      if (deliveryStatus === "parcel_delivered") {
        const riderQuery = { _id: new ObjectId(riderId) };

        const riderUpdateDoc = {
          $set: {
            workStatus: "available",
          },
        };
        const riderResult = await ridersCollection.updateOne(
          riderQuery,
          riderUpdateDoc,
        );
      }

      const result = await parcelCollection.updateOne(query, updateDoc);
      await logTracking(trackingId, deliveryStatus);
      res.send(result);
    });

    app.get("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelCollection.findOne(query);
      res.send(result);
    });

    // Rider dashboard stats — total delivered & total earnings
    app.get("/riders/dashboard/stats", verifyToken, async (req, res) => {
      const riderEmail = req.query.riderEmail;

      if (!riderEmail) {
        return res.status(400).send({ message: "riderEmail is required" });
      }

      if (riderEmail !== req.decoded_email) {
        return res.status(403).send({ message: "Forbidden access" });
      }

      const deliveredParcels = await parcelCollection
        .find({ riderEmail, deliveryStatus: "parcel_delivered" })
        .toArray();

      const totalDelivered = deliveredParcels.length;

      // Same district = 80% of cost, different district = 60% of cost
      const totalEarnings = deliveredParcels.reduce((sum, parcel) => {
        const rate =
          parcel.senderDistricts === parcel.receiverDistrict ? 0.8 : 0.6;
        return sum + (parcel.cost || 0) * rate;
      }, 0);

      res.send({
        totalDelivered,
        totalEarnings: parseFloat(totalEarnings.toFixed(2)),
      });
    });

    app.get("/parcels/delivery-status/stats", async (req, res) => {
      const pipeline = [
        {
          $group: {
            _id: "$deliveryStatus",
            count: { $sum: 1 },
          },
        },
      ];
      const result = await parcelCollection.aggregate(pipeline).toArray();
      res.send(result);
    });

    app.post("/parcels", async (req, res) => {
      const parcel = req.body;
      const trackingId = generateTrackingId();
      parcel.createAt = new Date();
      parcel.trackingId = trackingId;
      await logTracking(trackingId, "parcel_created");
      const result = await parcelCollection.insertOne(parcel);
      res.send(result);
    });

    app.patch("/parcels/:id", async (req, res) => {
      const { riderId, riderEmail, riderName, trackingId } = req.body;
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };

      const updatedDoc = {
        $set: {
          deliveryStatus: "rider_assigned",
          riderId: riderId,
          riderName: riderName,
          riderEmail: riderEmail,
        },
      };

      await logTracking(trackingId, "rider_assigned");

      const result = await parcelCollection.updateOne(query, updatedDoc);

      // update rider

      const riderQuery = { _id: new ObjectId(riderId) };

      const riderUpdateDoc = {
        $set: {
          workStatus: "in_delivery",
        },
      };
      const riderResult = await ridersCollection.updateOne(
        riderQuery,
        riderUpdateDoc,
      );
      res.send(riderResult);
    });

    app.delete("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelCollection.deleteOne(query);
      res.send(result);
    });

    // be a rider api

    app.post("/riders", async (req, res) => {
      const rider = req.body;
      const email = rider.email;
      rider.created_at = new Date();
      rider.status = "pending";
      const existRider = await ridersCollection.findOne({ email });
      if (existRider) {
        return res.send({ message: "Already Exists" });
      }
      const result = await ridersCollection.insertOne(rider);
      res.send(rider);
    });

    // rider get

    app.get("/riders", verifyToken, verifyAdmin, async (req, res) => {
      const { status, district, workStatus } = req.query;
      const query = {};
      if (status) {
        query.status = status;
      }

      if (district) {
        query.district = district;
      }

      if (workStatus) {
        query.workStatus = workStatus;
      }

      const cursor = ridersCollection.find(query).sort({ created_at: -1 });
      const result = await cursor.toArray();
      res.send(result);
    });

    app.patch("/riders/:id", verifyToken, verifyAdmin, async (req, res) => {
      const status = req.body.status;
      const id = req.params.id;

      const query = { _id: new ObjectId(id) };

      const updatedDoc = {
        $set: {
          status: status,
          workStatus: "available",
        },
      };

      const result = await ridersCollection.updateOne(query, updatedDoc);

      const email = req.body.email;
      const userQuery = { email };

      if (status === "approved") {
        const updateUser = {
          $set: {
            role: "rider",
          },
        };

        const userResult = await userCollection.updateOne(
          userQuery,
          updateUser,
        );

        return res.send(userResult);
      }

      if (status === "rejected") {
        const updateUser = {
          $set: {
            role: "user",
          },
        };

        const userResult = await userCollection.updateOne(
          userQuery,
          updateUser,
        );

        return res.send(userResult);
      }

      return res.send(result);
    });

    // deleted

    app.delete("/riders/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await ridersCollection.deleteOne(query);
      res.send(result);
    });

    // payment related apis

    // new

    app.get("/payment", verifyToken, async (req, res) => {
      const email = req.query.email;
      const query = {};
      if (email) {
        query.customer_email = email;
        if (email !== req.decoded_email) {
          return res.status(403).send({ message: "forbidden access" });
        }
      }
      // console.log(req.headers);
      const cursor = paymentCollection.find(query);
      const result = await cursor.toArray();
      res.send(result);
    });

    app.post("/payment-checkout-session", async (req, res) => {
      const parcelInfo = req.body;
      const amount = parseInt(parcelInfo.cost) * 100;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            // Provide the exact Price ID (for example, price_1234) of the product you want to sell
            price_data: {
              currency: "bdt",
              product_data: {
                name: `Pay for this ${parcelInfo.parcelName}`,
              },
              unit_amount: amount,
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        metadata: {
          parcelId: parcelInfo.parcelId,
          parcelName: parcelInfo.parcelName,
          trackingId: parcelInfo.trackingId,
        },
        customer_email: parcelInfo.senderEmail,
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
      });
      res.send({ url: session.url });
    });

    app.patch("/payment-success", async (req, res) => {
      const sessionId = req.query.session_id;
      if (!sessionId) return res.status(400).send("No session ID");

      try {
        const session = await stripe.checkout.sessions.retrieve(sessionId);
        const transactionId = session.payment_intent;
        const parcelId = session.metadata.parcelId;

        // ১. প্রথমেই চেক করুন এই transactionId দিয়ে অলরেডি পেমেন্ট সেভ করা হয়েছে কিনা
        const existingPayment = await paymentCollection.findOne({
          transactionId,
        });

        if (existingPayment) {
          // যদি আগে থেকেই থাকে, তবে নতুন করে সেভ না করে ওই ডাটাই পাঠিয়ে দিন
          return res.send({
            success: true,
            message: "Already processed",
            trackingId: existingPayment.trackingId,
            transactionId: existingPayment.transactionId,
            amount: existingPayment.amount,
            status: existingPayment.paymentStatus,
          });
        }

        // ২. যদি পেমেন্ট নতুন হয় এবং স্ট্যাটাস paid থাকে
        if (session.payment_status === "paid") {
          const trackingID = session.metadata.trackingId;
          const amount = session.amount_total / 100;

          // পেমেন্ট অবজেক্ট তৈরি
          const payment = {
            amount,
            currency: session.currency,
            customer_email: session.customer_email,
            parcelId: parcelId,
            parcelName: session.metadata.parcelName,
            transactionId,
            paymentStatus: session.payment_status,
            paidAt: new Date(),
            trackingId: trackingID,
          };

          await logTracking(trackingID, "pending-pickup");

          // ডাটাবেসে সেভ করা
          const resultPayment = await paymentCollection.insertOne(payment);

          // পার্সেলে আপডেট করা
          await parcelCollection.updateOne(
            { _id: new ObjectId(parcelId) },
            {
              $set: {
                payment_status: "paid",
                deliveryStatus: "pending-pickup",
                status: "paid",
                trackingId: trackingID,
              },
            },
          );

          return res.send({
            success: true,
            trackingId: trackingID,
            status: session.payment_status,
            amount,
            transactionId,
          });
        }
      } catch (error) {
        res.status(500).send({ success: false, error: error.message });
      }
    });

    app.get("/trackings/:trackingId/logs", async (req, res) => {
      const trackingId = req.params.trackingId;
      const query = { trackingId };
      // console.log(query);
      const result = await trackingsCollection.find(query).toArray();
      res.send(result);
    });
    // old
    // app.post("/create-checkout-session", async (req, res) => {
    //   const paymentInfo = req.body;
    //   const amount = parseInt(paymentInfo.cost) * 100;

    //   const session = await stripe.checkout.sessions.create({
    //     line_items: [
    //       {
    //         // Provide the exact Price ID (for example, price_1234) of the product you want to sell
    //         price_data: {
    //           currency: "BDT",
    //           product_data: {
    //             name: paymentInfo.parcelName,
    //           },
    //           unit_amount: amount,
    //         },
    //         quantity: 1,
    //       },
    //     ],
    //     mode: "payment",
    //     metadata: {
    //       parcelId: paymentInfo.parcelId,
    //     },
    //     customer_email: paymentInfo.senderEmail,
    //     success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?success=true`,
    //     cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
    //   });
    //   console.log(session);
    //   res.send({ url: session.url });
    // });

    // Send a ping to confirm a successful connection
    // await client.db("admin").command({ ping: 1 });
    // console.log(
    //   "Pinged your deployment. You successfully connected to MongoDB!",
    // );
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("zap shifting shifting");
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
