import { PrismaClient } from "@prisma/client";

const createPrismaClient = () => {
  const baseClient = new PrismaClient();

  return baseClient.$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          try {
            return await query(args);
          } catch (error) {
            const msg = error?.message || "";
            if (
              msg.includes("Server has closed the connection") ||
              error?.code === "P1017" ||
              error?.code === "P1001"
            ) {
              await baseClient.$disconnect();
              await baseClient.$connect();
              return await query(args);
            }
            throw error;
          }
        },
      },
    },
  });
};

const prisma = global.prismaGlobal ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  global.prismaGlobal = prisma;
}

export default prisma;